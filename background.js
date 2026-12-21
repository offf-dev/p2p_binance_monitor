// background.js — service worker.
//
// Единственный читатель Telegram-бота. Раньше getUpdates крутился в content script
// и делил лок между вкладками через storage: при каждом переходе по странице лок
// терялся, новая вкладка ждала его протухания и пропускала команды — отсюда
// «/resume надо слать несколько раз». Здесь опрос живёт вне страниц, а вкладкой
// мы управляем через chrome.tabs: можем перейти на список, перезагрузить зависшую
// страницу или открыть новую.

const P2P_URL = 'https://p2p.binance.com/ru/trade/Monobank/USDT?fiat=UAH';
const BINANCE_TABS = '*://*.binance.com/*';
const ORDER_RE = /fiatOrderDetail|orderNo=/i;
const LIST_RE = /\/trade\//i;

const TG_LONG_POLL_SEC = 25;
const TG_MAX_CMD_AGE_SEC = 120;
// Сколько ждём, пока вкладка после перехода отрапортует, что загрузилась
const RESUME_TIMEOUT_MS = 60000;

const TG_COMMANDS = {
    '/resume': 'resume',
    '/stop': 'stop',
    '/status': 'status',
    '/price': 'price',
    '/amount': 'amount',
    '/order': 'order',
    '/paid': 'paid',
    '/cancel': 'cancel',
    '/chat': 'chat',
    '/msg': 'msg',
    '/screen': 'screen',
    '/help': 'help',
    '/start': 'help'   // Telegram шлёт /start при первом открытии чата с ботом
};

const TG_MENU = [
    { command: 'status', description: 'Что сейчас происходит' },
    { command: 'resume', description: 'Вернуться к объявлениям и продолжить мониторинг' },
    { command: 'stop', description: 'Остановить мониторинг' },
    { command: 'price', description: 'Целевой курс: /price 46.20' },
    { command: 'amount', description: 'Сумма, UAH: /amount 1000 5000 (макс. можно не писать)' },
    { command: 'order', description: 'Детали открытого ордера' },
    { command: 'paid', description: 'Отметить ордер оплаченным' },
    { command: 'cancel', description: 'Отменить ордер' },
    { command: 'chat', description: 'Последние сообщения чата ордера' },
    { command: 'screen', description: 'Что на экране: окна и кнопки' },
    { command: 'help', description: 'Список команд' }
];

const TG_HELP = [
    'Binance P2P:',
    '/status — что сейчас происходит',
    '/resume — вернуться к объявлениям и продолжить мониторинг',
    '/stop — остановить мониторинг',
    '/price 46.20 — целевой курс (не выше)',
    '/amount 1000 5000 — сумма от и до, UAH; /amount 1000 — без верхней границы',
    '',
    'Ордер:',
    '/order — детали ордера и реквизиты',
    '/paid — «я оплатил» (с подтверждением)',
    '/cancel — отменить ордер (с подтверждением)',
    '/chat — последние сообщения чата',
    'Любой текст без «/» уходит продавцу в чат ордера, фото и файлы — тоже.',
    '',
    '/screen — показать открытое окно Binance и нажимать его кнопки отсюда'
].join('\n');

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const clip = (s, n = 4000) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

// ===== Конфиг =====
// telegram.config.json в .gitignore: его может не быть. Пустой результат не кешируем,
// чтобы файл подхватился без перезагрузки расширения.
let cfgCache = null;
async function getConfig() {
    if (cfgCache) return cfgCache;
    try {
        const res = await fetch(chrome.runtime.getURL('telegram.config.json'));
        const cfg = res.ok ? await res.json() : null;
        const out = { token: String(cfg?.token || '').trim(), chatId: String(cfg?.chatId || '').trim() };
        if (out.token && out.chatId) cfgCache = out;
        return out;
    } catch (e) {
        return { token: '', chatId: '' };
    }
}

// ===== Telegram API =====
async function tgCall(method, params = {}) {
    const { token } = await getConfig();
    if (!token) return { ok: false, description: 'нет token/chatId в telegram.config.json' };
    try {
        const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(params)
        });
        const json = await res.json();
        if (!json.ok && !/not modified/i.test(json.description || '')) {
            console.warn(`[P2P Monitor] TG ${method}:`, json.description);
        }
        return json;
    } catch (e) {
        console.warn(`[P2P Monitor] TG ${method}:`, e);
        return { ok: false, description: e.message };
    }
}

const markup = keyboard => (keyboard?.length ? { reply_markup: { inline_keyboard: keyboard } } : {});

async function tgSend(text, keyboard) {
    const { chatId } = await getConfig();
    if (!chatId) return { ok: false, description: 'нет token/chatId в telegram.config.json' };
    return tgCall('sendMessage', {
        chat_id: chatId, text: clip(String(text)), disable_web_page_preview: true, ...markup(keyboard)
    });
}

// Редактируем сообщение с кнопками; если не вышло (слишком старое и т.п.) — шлём новое
async function tgEdit(messageId, text, keyboard) {
    const { chatId } = await getConfig();
    const res = await tgCall('editMessageText', {
        chat_id: chatId, message_id: messageId, text: clip(String(text)),
        disable_web_page_preview: true, ...markup(keyboard)
    });
    if (res.ok || /not modified/i.test(res.description || '')) return res;
    return tgSend(text, keyboard);
}

async function reply(r, editId) {
    if (!r?.text) return;
    return editId && r.edit !== false ? tgEdit(editId, r.text, r.keyboard) : tgSend(r.text, r.keyboard);
}

function dataUrlToBlob(dataUrl) {
    const [head, b64] = dataUrl.split(',');
    const mime = (head.match(/data:([^;]+)/) || [])[1] || 'application/octet-stream';
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: mime });
}

async function blobToDataUrl(blob) {
    const buf = new Uint8Array(await blob.arrayBuffer());
    let bin = '';
    for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
    return `data:${blob.type || 'application/octet-stream'};base64,${btoa(bin)}`;
}

// Картинка из чата Binance. Content script отдаёт dataUrl, если смог прочитать её сам
// (blob:, свой origin), иначе только src — тогда качаем отсюда: у фона есть host_permissions.
async function tgSendPhoto({ dataUrl, src, caption }) {
    const { token, chatId } = await getConfig();
    if (!token || !chatId) return { ok: false };
    try {
        const blob = dataUrl ? dataUrlToBlob(dataUrl) : await (await fetch(src, { credentials: 'include' })).blob();
        if (!blob.size) throw new Error('пустой файл');
        const form = new FormData();
        form.append('chat_id', chatId);
        if (caption) form.append('caption', clip(caption, 1000));
        form.append('photo', blob, 'image.jpg');
        const res = await fetch(`https://api.telegram.org/bot${token}/sendPhoto`, { method: 'POST', body: form });
        const json = await res.json();
        if (json.ok) return json;
        throw new Error(json.description);
    } catch (e) {
        console.warn('[P2P Monitor] sendPhoto:', e);
        return tgSend(`${caption || ''}\n[изображение не удалось переслать${src && !src.startsWith('blob:') ? `: ${src}` : ''}]`.trim());
    }
}

// ===== Вкладки =====
const isOrderTab = t => ORDER_RE.test(t.url || '');
const isListTab = t => LIST_RE.test(t.url || '') && !isOrderTab(t);

async function session(keys) {
    return chrome.storage.session.get(keys);
}

async function binanceTabs() {
    try {
        return await chrome.tabs.query({ url: BINANCE_TABS });
    } catch (e) {
        return [];
    }
}

// kind: 'order' — только вкладка с ордером; 'monitor' — где идёт/шёл мониторинг; 'any'
async function pickTab(kind) {
    const tabs = await binanceTabs();
    if (!tabs.length) return null;
    const { mainTabId } = await session('mainTabId');
    const main = tabs.find(t => t.id === mainTabId);

    if (kind === 'order') {
        return (main && isOrderTab(main) ? main : null) || tabs.find(isOrderTab) || null;
    }
    return main
        || tabs.find(isListTab)
        || tabs.find(isOrderTab)
        || tabs.find(t => t.active)
        || tabs[0];
}

async function sendToTab(tabId, msg) {
    try {
        const res = await chrome.tabs.sendMessage(tabId, msg);
        return res ?? { text: '⚠️ Вкладка ничего не ответила' };
    } catch (e) {
        return null;   // content script не загружен или страница зависла
    }
}

const NO_RECEIVER = {
    text: '⚠️ Вкладка Binance не отвечает (грузится или зависла).\n/resume — перезагрузить страницу объявлений',
    keyboard: [[{ text: '↩️ Перезагрузить к объявлениям', callback_data: 'r:here' }]]
};

// ===== /resume =====
// Флаг «после загрузки запусти мониторинг» привязан к конкретной вкладке и живёт
// в session storage, поэтому переживает перезапуск service worker'а.
async function setPendingResume(tabId) {
    await chrome.storage.session.set({ pendingResume: { tabId, ts: Date.now() }, mainTabId: tabId });
    setTimeout(() => checkResumeStuck(tabId), RESUME_TIMEOUT_MS);
}

async function checkResumeStuck(tabId) {
    const { pendingResume } = await session('pendingResume');
    if (pendingResume?.tabId !== tabId || Date.now() - pendingResume.ts < RESUME_TIMEOUT_MS - 1000) return;
    // Вкладка так и не отрапортовала — пробуем один раз перезагрузить
    if (pendingResume.retried) {
        await chrome.storage.session.remove('pendingResume');
        await tgSend('⚠️ Страница объявлений так и не загрузилась. Проверьте компьютер/интернет.',
            [[{ text: '🔁 Ещё раз', callback_data: 'c:resume' }]]);
        return;
    }
    await chrome.storage.session.set({ pendingResume: { tabId, ts: Date.now(), retried: true } });
    setTimeout(() => checkResumeStuck(tabId), RESUME_TIMEOUT_MS);
    await tgSend('⏳ Страница не отвечает минуту — перезагружаю ещё раз...');
    try {
        await chrome.tabs.update(tabId, { url: P2P_URL });
    } catch (e) {
        await openNewListTab();
    }
}

async function openNewListTab() {
    const tab = await chrome.tabs.create({ url: P2P_URL, active: true });
    await setPendingResume(tab.id);
    return tab;
}

async function navigateAndResume(tabId, why) {
    await setPendingResume(tabId);
    try {
        await chrome.tabs.update(tabId, { url: P2P_URL, active: true });
    } catch (e) {
        await openNewListTab();
    }
    return { text: `↩️ Возвращаюсь на страницу объявлений...${why ? `\n(${why})` : ''}` };
}

// where: null — решить самим; 'here' — увести текущую вкладку; 'new' — новая вкладка
async function cmdResume(where) {
    const { pendingResume } = await session('pendingResume');
    if (pendingResume && Date.now() - pendingResume.ts < 30000 && where === null) {
        return { text: '⏳ Уже возобновляю — дождитесь сообщения о запуске.' };
    }

    if (where === 'new') {
        await openNewListTab();
        return { text: '➕ Открываю объявления в новой вкладке, мониторинг запустится после загрузки.' };
    }

    const tab = await pickTab('monitor');
    if (!tab) {
        await openNewListTab();
        return { text: '➕ Вкладок Binance не было — открываю объявления.' };
    }

    // Со страницы ордера молча не уходим: там может идти переписка с продавцом
    if (isOrderTab(tab) && where === null) {
        return {
            text: 'Сейчас открыт ордер. Уйти с него к объявлениям?\n(Сам ордер на Binance никуда не денется.)',
            keyboard: [[
                { text: '↩️ Уйти к объявлениям', callback_data: 'r:here' },
                { text: '➕ В новой вкладке', callback_data: 'r:new' }
            ]]
        };
    }

    if (where === null) {
        const res = await sendToTab(tab.id, { type: 'cmd', action: 'resume_try' });
        if (res?.ok) {
            await chrome.storage.session.set({ mainTabId: tab.id });
            return res;
        }
        return navigateAndResume(tab.id, res?.reason || 'вкладка не отвечала');
    }
    return navigateAndResume(tab.id, '');
}

// ===== Обработка команд =====
const ORDER_ACTIONS = new Set(['order', 'paid', 'cancel', 'chat', 'msg', 'paid_do', 'cancel_do']);
const MONITOR_ACTIONS = new Set(['stop', 'price', 'amount']);

async function runCommand(action, text, editId = null) {
    if (action === 'help') return reply({ text: TG_HELP });
    if (action === 'resume') return reply(await cmdResume(null), editId);
    if (action === 'unknown') return reply({ text: `Не знаю команду «${text}».\n\n${TG_HELP}` });

    let tab;
    if (ORDER_ACTIONS.has(action)) {
        tab = await pickTab('order');
        if (!tab) return reply({ text: 'Открытого ордера нет (вкладки со страницей ордера не нашёл).' }, editId);
    } else if (MONITOR_ACTIONS.has(action)) {
        tab = await pickTab('monitor');
    } else {
        tab = await pickTab('any');
    }
    if (!tab) {
        return reply({
            text: 'Вкладок Binance не открыто.',
            keyboard: [[{ text: '▶️ Открыть и мониторить', callback_data: 'c:resume' }]]
        }, editId);
    }

    const res = await sendToTab(tab.id, { type: 'cmd', action, text });
    return reply(res || NO_RECEIVER, editId);
}

async function handleCallback(q) {
    const data = q.data || '';
    const editId = q.message?.message_id;
    tgCall('answerCallbackQuery', { callback_query_id: q.id });

    if (data === 'n') {
        return tgEdit(editId, `${q.message?.text || ''}\n\n✖️ Отменено`.trim());
    }
    if (data === 'r:here' || data === 'r:new') {
        return reply(await cmdResume(data === 'r:here' ? 'here' : 'new'), editId);
    }
    if (data.startsWith('c:')) {
        // Кнопки-команды под уведомлениями: ответ отдельным сообщением,
        // чтобы не затирать само уведомление
        return runCommand(data.slice(2), '/' + data.slice(2), null);
    }
    if (data === 'y:paid' || data === 'y:cancel') {
        return runCommand(data === 'y:paid' ? 'paid_do' : 'cancel_do', '', editId);
    }
    if (data.startsWith('u:')) {
        // u:<tabId>:<snapshot>:<index> — нажатие кнопки из /screen
        const [, tabId, snap, idx] = data.split(':');
        const res = await sendToTab(Number(tabId), { type: 'cmd', action: 'ui_click', snap: Number(snap), idx: Number(idx) });
        return reply(res || NO_RECEIVER, editId);
    }
}

// Фото/файл из Telegram — в чат ордера (например, квитанция об оплате)
async function handleFile(msg) {
    const tab = await pickTab('order');
    if (!tab) return tgSend('Открытого ордера нет — файл никуда не отправлен.');

    const photo = msg.photo?.[msg.photo.length - 1];
    const doc = msg.document;
    const fileId = photo?.file_id || doc?.file_id;
    const name = doc?.file_name || 'photo.jpg';
    const { token } = await getConfig();

    try {
        const info = await tgCall('getFile', { file_id: fileId });
        if (!info.ok) throw new Error(info.description);
        const blob = await (await fetch(`https://api.telegram.org/file/bot${token}/${info.result.file_path}`)).blob();
        const typed = blob.type && blob.type !== 'application/octet-stream'
            ? blob
            : new Blob([blob], { type: doc?.mime_type || 'image/jpeg' });
        const res = await sendToTab(tab.id, {
            type: 'cmd', action: 'chat_file',
            file: { dataUrl: await blobToDataUrl(typed), name, mime: typed.type },
            caption: msg.caption || ''
        });
        return reply(res || NO_RECEIVER);
    } catch (e) {
        return tgSend(`⚠️ Не удалось забрать файл из Telegram: ${e.message}`);
    }
}

function classifyMessage(text) {
    const word = text.toLowerCase().split(/[\s@]/)[0];
    if (TG_COMMANDS[word]) return TG_COMMANDS[word];
    if (word.startsWith('/')) return 'unknown';
    return null;
}

async function handleUpdate(u, chatId) {
    if (u.callback_query) {
        if (String(u.callback_query.message?.chat?.id) !== chatId) return;
        return handleCallback(u.callback_query);
    }

    const msg = u.message;
    // Писать боту может кто угодно — слушаем только свой чат
    if (!msg || String(msg.chat?.id) !== chatId) return;
    // Команды, пролежавшие в очереди (браузер был закрыт), не выполняем
    const ageSec = Date.now() / 1000 - (msg.date || 0);
    if (ageSec > TG_MAX_CMD_AGE_SEC) {
        console.log('[P2P Monitor] TG: пропускаю старое сообщение', Math.round(ageSec) + 'с');
        return;
    }

    if (msg.photo || msg.document) return handleFile(msg);

    const text = (msg.text || '').trim();
    if (!text) return;
    const action = classifyMessage(text);
    console.log('[P2P Monitor] TG:', text);
    // Обычный текст — это сообщение продавцу
    if (action === null) return runCommand('msg', text);
    if (action === 'msg') return runCommand('msg', text.replace(/^\/msg(@\S+)?\s*/i, ''));
    return runCommand(action, text);
}

// ===== Long polling =====
const botIdOf = token => String(token).split(':')[0];

async function getOffset(token) {
    const { tgOffsetByBot } = await chrome.storage.local.get('tgOffsetByBot');
    // update_id у каждого бота свой: offset от другого бота спрятал бы все апдейты
    return tgOffsetByBot?.bot === botIdOf(token) ? tgOffsetByBot.offset : 0;
}

async function saveOffset(token, offset) {
    await chrome.storage.local.set({ tgOffsetByBot: { bot: botIdOf(token), offset } });
}

async function ensureMenu(token) {
    const { tgMenuSetFor } = await chrome.storage.local.get('tgMenuSetFor');
    const key = `${botIdOf(token)}:${TG_MENU.map(c => c.command).join(',')}`;
    if (tgMenuSetFor === key) return;
    const res = await tgCall('setMyCommands', { commands: TG_MENU });
    if (res.ok) await chrome.storage.local.set({ tgMenuSetFor: key });
}

let polling = false;

async function pollLoop() {
    let prepared = false;
    // eslint-disable-next-line no-constant-condition
    while (true) {
        try {
            const { token, chatId } = await getConfig();
            if (!token || !chatId) { await sleep(15000); continue; }
            if (!prepared) {
                // Если у бота висит webhook, getUpdates молча не работает
                await tgCall('deleteWebhook');
                await ensureMenu(token);
                prepared = true;
            }

            const offset = await getOffset(token);
            const url = `https://api.telegram.org/bot${token}/getUpdates?offset=${offset}` +
                `&timeout=${TG_LONG_POLL_SEC}&allowed_updates=${encodeURIComponent('["message","callback_query"]')}`;
            const json = await (await fetch(url)).json();
            if (!json.ok) {
                const err = new Error(json.description || 'getUpdates failed');
                err.errorCode = json.error_code;
                throw err;
            }

            for (const u of json.result) {
                // Подтверждаем до выполнения: лучше потерять команду, чем дважды нажать «оплачено»
                await saveOffset(token, u.update_id + 1);
                try {
                    await handleUpdate(u, chatId);
                } catch (e) {
                    console.error('[P2P Monitor] TG update:', e);
                    await tgSend(`⚠️ Ошибка при обработке: ${e.message}`);
                }
            }
        } catch (e) {
            // 409 = этого бота читает кто-то ещё (второй профиль Chrome?)
            const conflict = e.errorCode === 409;
            console.warn('[P2P Monitor] TG poll:', e.message || e);
            await sleep(conflict ? 30000 : 5000);
        }
    }
}

function startPolling() {
    if (polling) return;
    polling = true;
    pollLoop().finally(() => { polling = false; });
}

// ===== Сообщения от вкладок =====
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    const tabId = sender.tab?.id;
    (async () => {
        switch (msg?.type) {
            case 'tg_send': {
                const res = await tgSend(msg.text, msg.keyboard);
                return { ok: !!res.ok, reason: res.description || '', messageId: res.result?.message_id };
            }
            case 'tg_status': {
                const { token, chatId } = await getConfig();
                return { configured: !!(token && chatId) };
            }
            case 'tg_photo':
                return tgSendPhoto(msg);
            case 'tg_test': {
                const res = await tgSend('P2P Monitor: тестовое сообщение ✅');
                const me = await tgCall('getMe');
                return { ok: !!res.ok, reason: res.description || '', bot: me.ok ? me.result.username : '' };
            }
            case 'hello': {
                // Вкладка загрузилась или сменила URL. Отвечаем, надо ли ей запускать мониторинг.
                const { pendingResume, mainTabId, monitorWanted } = await session(['pendingResume', 'mainTabId', 'monitorWanted']);
                if (msg.page === 'order') await chrome.storage.session.set({ mainTabId: tabId });
                let resume = null;
                if (pendingResume?.tabId === tabId) {
                    await chrome.storage.session.remove('pendingResume');
                    resume = 'requested';
                } else if (monitorWanted && mainTabId === tabId && msg.page === 'list' && !msg.monitoring) {
                    // Мониторинг шёл, а страница перезагрузилась сама — поднимаем его снова
                    resume = 'reloaded';
                }
                return { tabId, resume };
            }
            case 'state': {
                if (msg.monitoring) {
                    await chrome.storage.session.set({ mainTabId: tabId, monitorWanted: true });
                } else {
                    const { mainTabId } = await session('mainTabId');
                    if (mainTabId === tabId) await chrome.storage.session.set({ monitorWanted: false });
                }
                return { ok: true };
            }
            case 'resume_self':
                // Вкладка сама просит вернуть её к объявлениям (объявление ушло и т.п.)
                return navigateAndResume(tabId, '');
            default:
                return null;
        }
    })().then(sendResponse, e => sendResponse({ ok: false, reason: e.message }));
    return true;
});

chrome.tabs.onRemoved.addListener(async tabId => {
    const { mainTabId } = await session('mainTabId');
    if (mainTabId === tabId) await chrome.storage.session.remove(['mainTabId', 'monitorWanted']);
});

// ===== Жизненный цикл =====
// После перезагрузки расширения старые content scripts отваливаются от него —
// перезагружаем вкладки Binance сами (раньше это делал сам content.js на каждой загрузке).
chrome.runtime.onInstalled.addListener(async ({ reason }) => {
    await chrome.storage.local.remove(['tgPollLock', 'tgHandledIds', 'p2pResumeOnLoad']);
    if (reason === 'install' || reason === 'update') {
        for (const t of await binanceTabs()) chrome.tabs.reload(t.id).catch(() => {});
    }
    startPolling();
});

chrome.runtime.onStartup.addListener(startPolling);

// MV3 усыпляет service worker через 30 с без событий. Вызов API расширения
// продлевает ему жизнь, а будильник поднимет опрос, если воркер всё же выгрузили.
setInterval(() => chrome.runtime.getPlatformInfo(() => {}), 20000);
chrome.alarms.create('tg-keepalive', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(startPolling);

startPolling();
