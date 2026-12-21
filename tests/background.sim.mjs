// Прогон background.js в Node с поддельными chrome.* и Telegram API.
// Запуск: node tests/background.sim.mjs  (Node 18+, без зависимостей)
//
// Проверяет маршрутизацию команд, а не страницу Binance: content.js тут заменён
// заглушкой, которая отвечает «ответ вкладки <action>».
import fs from 'fs';
import assert from 'assert/strict';

const code = fs.readFileSync(new URL('../background.js', import.meta.url), 'utf8');

const sent = [];            // [method, text, reply_markup]
let updatesQueue = [];
const local = {};
const sess = {};
const store = o => ({
    get: async k => {
        const r = {};
        (Array.isArray(k) ? k : [k]).forEach(x => { if (x in o) r[x] = o[x]; });
        return r;
    },
    set: async v => Object.assign(o, v),
    remove: async k => (Array.isArray(k) ? k : [k]).forEach(x => delete o[x])
});

let tabs = [];
let msgListener;
const tabMsgs = [];

globalThis.chrome = {
    runtime: {
        getURL: p => 'ext://' + p,
        onMessage: { addListener: f => { msgListener = f; } },
        onInstalled: { addListener() {} },
        onStartup: { addListener() {} },
        getPlatformInfo() {}
    },
    storage: { local: store(local), session: store(sess) },
    tabs: {
        query: async () => tabs,
        create: async ({ url }) => { const t = { id: 7, url }; tabs.push(t); return t; },
        update: async (id, { url }) => { tabs.find(t => t.id === id).url = url; },
        reload: async () => {},
        sendMessage: async (id, m) => {
            tabMsgs.push([id, m]);
            if (m.action === 'resume_try') return { ok: false, reason: 'нет таблицы' };
            return { text: 'ответ вкладки ' + m.action };
        },
        onRemoved: { addListener() {} }
    },
    alarms: { create() {}, onAlarm: { addListener() {} } }
};
globalThis.setInterval = () => 0;
globalThis.fetch = async (url, opt) => {
    if (url === 'ext://telegram.config.json') {
        return { ok: true, json: async () => ({ token: '1:x', chatId: '42' }) };
    }
    if (url.includes('/getUpdates')) {
        const r = updatesQueue;
        updatesQueue = [];
        if (!r.length) await new Promise(res => setTimeout(res, 50));
        return { json: async () => ({ ok: true, result: r }) };
    }
    const method = url.split('/').pop();
    const body = opt?.body ? JSON.parse(opt.body) : {};
    sent.push([method, body.text || '', JSON.stringify(body.reply_markup || '')]);
    return { json: async () => ({ ok: true, result: { message_id: 1, username: 'bot' } }) };
};

// background.js — обычный скрипт service worker'а, не модуль
// eslint-disable-next-line no-eval
(0, eval)(code);

const now = () => Math.floor(Date.now() / 1000);
const msg = (id, text) => ({ update_id: id, message: { chat: { id: 42 }, date: now(), text } });
const cb = (id, data) => ({ update_id: id, callback_query: { id: 'q', data, message: { message_id: 9, chat: { id: 42 }, text: 'x' } } });
const wait = ms => new Promise(r => setTimeout(r, ms));
const call = (m, tabId) => new Promise(r => msgListener(m, { tab: { id: tabId } }, r));
const texts = () => sent.filter(s => s[0] === 'sendMessage' || s[0] === 'editMessageText').map(s => s[1]);

// 1. Вкладок нет: /resume открывает новую; второй /resume подряд не дублирует
updatesQueue = [msg(1, '/resume'), msg(2, '/resume')];
await wait(300);
assert.equal(tabs.length, 1, 'создана одна вкладка');
assert.equal(sess.pendingResume?.tabId, 7);
assert.ok(texts().some(t => t.includes('Уже возобновляю')), 'повторный /resume склеен');

// 2. Вкладка загрузилась → получает команду запустить мониторинг
assert.deepEqual(await call({ type: 'hello', page: 'list', monitoring: false }, 7), { tabId: 7, resume: 'requested' });
await call({ type: 'state', monitoring: true }, 7);
assert.equal(sess.monitorWanted, true);

// 3. Команды мониторинга идут во вкладку; без ордера текст продавцу не уходит
updatesQueue = [msg(3, '/price 46.1'), msg(4, 'привет продавец'), cb(5, 'u:7:3:1')];
await wait(300);
assert.ok(tabMsgs.some(([, m]) => m.action === 'price'));
assert.ok(texts().some(t => t.includes('Открытого ордера нет')));
assert.ok(tabMsgs.some(([, m]) => m.action === 'ui_click' && m.snap === 3 && m.idx === 1));

// 4. Вкладка на странице ордера: текст → чат, /resume спрашивает, y:paid → paid_do
tabs[0].url = 'https://p2p.binance.com/ru/fiatOrderDetail?orderNo=123';
updatesQueue = [msg(6, 'привет продавец'), msg(7, '/resume'), cb(8, 'y:paid')];
await wait(300);
assert.ok(tabMsgs.some(([, m]) => m.action === 'msg' && m.text === 'привет продавец'));
assert.ok(texts().some(t => t.includes('Сейчас открыт ордер')));
assert.ok(tabMsgs.some(([, m]) => m.action === 'paid_do'));

// 5. Перезагрузка страницы при идущем мониторинге → поднять снова
assert.equal((await call({ type: 'hello', page: 'list', monitoring: false }, 7)).resume, 'reloaded');

// 6. Старые команды (браузер был закрыт) не выполняются
const before = tabMsgs.length;
updatesQueue = [{ update_id: 9, message: { chat: { id: 42 }, date: now() - 600, text: '/stop' } }];
await wait(300);
assert.equal(tabMsgs.length, before, 'команда старше 2 минут пропущена');

// 7. Чужой чат игнорируется
updatesQueue = [{ update_id: 10, message: { chat: { id: 99 }, date: now(), text: '/stop' } }];
await wait(300);
assert.equal(tabMsgs.length, before, 'чужой chat_id проигнорирован');

console.log('background.sim: все проверки прошли');
process.exit(0);
