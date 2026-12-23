// 心跳连接断开后的重试和恢复
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { EXT, launch, serve, html, test, sleep, until } = require('../lib/harness.js');

const script = fs.readFileSync(path.join(EXT, 'js/content-script.js'), 'utf8');

// 使用可控的计时器，覆盖连续失败和恢复，不必等待几十秒。
function mockPage(options = {}) {
    const ports = [], timers = [];
    let lastError, errorReads = 0, failConnect = !!options.failConnect, failPost = !!options.failPost;
    const runtime = {
        id: 'test-extension',
        onMessage: { addListener() { } },
        connect(id, info) {
            if (failConnect) { throw new Error('connect failed'); }
            const port = {
                id, name: info.name, messages: [],
                onMessage: { addListener(fn) { port.onMessageHandler = fn; } },
                onDisconnect: { addListener(fn) { port.onDisconnectHandler = fn; } },
                postMessage(message) {
                    if (failPost) { throw new Error('postMessage failed'); }
                    port.messages.push(message);
                },
                message(message) { port.onMessageHandler(message, port); },
                disconnect(error) {
                    lastError = error;
                    port.onDisconnectHandler(port);
                    lastError = undefined;
                },
            };
            ports.push(port);
            return port;
        },
        get lastError() { errorReads++; return lastError; },
    };
    const context = {
        chrome: { runtime },
        navigator: { userAgent: 'Chrome' },
        window: { addEventListener() { } },
        setTimeout(fn, delay) { const timer = { fn, delay }; timers.push(timer); return timer; },
    };
    vm.runInNewContext(script, context, { filename: path.join(EXT, 'js/content-script.js') });
    return { runtime, ports, timers, errorReads: () => errorReads, allowConnect() { failConnect = false; }, allowPost() { failPost = false; } };
}

test('心跳连接重试', async (c) => {
    const page = mockPage();
    c.check('首次连接发送心跳', page.ports.length === 1 && page.ports[0].name === 'HeartBeat' && page.ports[0].messages[0] === 'HeartBeat');

    const delays = [];
    for (let i = 0; i < 7; i++) {
        const port = page.ports[page.ports.length - 1];
        const attempts = page.ports.length;
        port.disconnect({ message: 'Receiving end does not exist.' });
        if (page.ports.length !== attempts || page.timers.length !== 1) { break; }
        const timer = page.timers.shift();
        delays.push(timer.delay);
        timer.fn();
    }
    c.check('连续失败时延迟重试并限制最大间隔', JSON.stringify(delays) === JSON.stringify([1000, 2000, 4000, 8000, 16000, 30000, 30000]), delays);
    c.check('断开时读取 lastError', page.errorReads() >= delays.length && delays.length === 7, page.errorReads());

    if (delays.length === 7) {
        let port = page.ports[page.ports.length - 1];
        port.message('other');
        port.disconnect();
        c.check('非心跳消息不重置间隔', page.timers.length === 1 && page.timers[0].delay === 30000);
        page.timers.shift().fn();
        port = page.ports[page.ports.length - 1];
        port.message('HeartBeat');
        port.disconnect();
        port.disconnect();
        c.check('收到心跳后重置间隔且只安排一次重试', page.timers.length === 1 && page.timers[0].delay === 1000, page.timers.map((timer) => timer.delay));
        const attempts = page.ports.length;
        page.runtime.id = undefined;
        page.timers.shift().fn();
        c.check('扩展上下文失效后停止重试', page.ports.length === attempts && page.timers.length === 0);
    }

    const expired = mockPage();
    expired.runtime.id = undefined;
    expired.ports[0].disconnect();
    c.check('断开时扩展上下文已失效则不安排重试', expired.ports.length === 1 && expired.timers.length === 0);

    try {
        const failed = mockPage({ failConnect: true });
        c.check('同步连接失败后安排重试', failed.timers.length === 1 && failed.timers[0].delay === 1000);
        failed.allowConnect();
        failed.timers.shift().fn();
        c.check('同步连接失败后可以恢复', failed.ports.length === 1 && failed.ports[0].messages[0] === 'HeartBeat');
    } catch (error) {
        c.check('同步连接失败不会中断页面脚本', false, String(error));
    }

    try {
        const failed = mockPage({ failPost: true });
        failed.ports[0].disconnect({ message: 'Port disconnected' });
        c.check('发送失败和断开事件只安排一次重试', failed.timers.length === 1 && failed.timers[0].delay === 1000);
        failed.allowPost();
        failed.timers.shift().fn();
        c.check('发送失败后可以恢复', failed.ports.length === 2 && failed.ports[1].messages[0] === 'HeartBeat');
    } catch (error) {
        c.check('发送失败不会中断页面脚本', false, String(error));
    }

    // 在隔离的 Chrome 资料目录中，主动断开后台连接以覆盖真实 Port 事件。
    const site = await serve((req, res) => html(res, 'heartbeat'));
    c.defer(site.close);
    const extension = fs.mkdtempSync(path.join(os.tmpdir(), 'cat-catch-heartbeat-'));
    c.defer(() => fs.rmSync(extension, { recursive: true, force: true }));
    const browser = await launch();
    c.defer(browser.close);
    await browser.sw.eval(`
        globalThis.testHeartbeatAttempts = 0;
        globalThis.testHeartbeatMessages = 0;
        globalThis.testHeartbeatDrop = true;
        chrome.runtime.onConnect.addListener((port) => {
            if (port.name !== 'HeartBeat') { return; }
            globalThis.testHeartbeatAttempts++;
            port.onMessage.addListener((message) => {
                if (message === 'HeartBeat') { globalThis.testHeartbeatMessages++; }
            });
            if (globalThis.testHeartbeatDrop) { setTimeout(() => port.disconnect(), 10); }
        });
    `);
    await browser.open(site.origin + '/heartbeat.html');
    const started = await until(() => browser.sw.eval('testHeartbeatAttempts > 0'), 5000);
    await sleep(1400);
    const attempts = await browser.sw.eval('testHeartbeatAttempts');
    console.log('    反复断开时的连接次数:', attempts);
    c.check('真实浏览器中反复断开时重试受限', !!started && attempts <= 3, attempts);
    await browser.sw.eval('testHeartbeatDrop = false');
    const messages = await browser.sw.eval('testHeartbeatMessages');
    const recovered = await until(() => browser.sw.eval(`testHeartbeatAttempts > ${attempts} && testHeartbeatMessages > ${messages}`), 7000);
    c.check('后台恢复后重新连接并收到心跳', !!recovered);
    const stable = await browser.sw.eval('testHeartbeatAttempts');
    await sleep(1400);
    c.check('连接稳定时不再重复连接', await browser.sw.eval('testHeartbeatAttempts') === stable);

    // 用同一份内容脚本和没有连接监听器的后台，模拟接收端不存在。
    fs.writeFileSync(path.join(extension, 'manifest.json'), JSON.stringify({
        manifest_version: 3,
        name: 'Heartbeat test',
        version: '1.0',
        background: { service_worker: 'background.js' },
        content_scripts: [{ matches: ['http://*/*'], js: ['content-script.js'], run_at: 'document_start' }],
    }));
    fs.writeFileSync(path.join(extension, 'background.js'), 'globalThis.testHeartbeatMessages = 0;');
    fs.writeFileSync(path.join(extension, 'content-script.js'), `
        globalThis.testHeartbeatAttempts = 0;
        const originalConnect = chrome.runtime.connect;
        chrome.runtime.connect = function (...args) {
            globalThis.testHeartbeatAttempts++;
            return originalConnect.apply(this, args);
        };
    ` + script);
    const { id } = await browser.cdp.send('Extensions.loadUnpacked', { path: extension });
    const worker = await until(async () => (await browser.targets()).find((target) => target.type === 'service_worker' && target.url.includes(id)), 5000);
    if (!worker) { throw new Error('测试后台没有启动'); }
    const noReceiverWorker = await browser.attach(worker.targetId, false);
    const noReceiverPage = await browser.open(site.origin + '/no-receiver.html');
    const context = await until(() => noReceiverPage.isolated(id), 5000);
    if (!context) { throw new Error('测试内容脚本没有加载'); }
    const attemptsInPage = () => noReceiverPage.eval('testHeartbeatAttempts', context);
    await until(async () => (await attemptsInPage()) > 0, 5000);
    await sleep(1400);
    const beforeRecovery = await attemptsInPage();
    console.log('    接收端不存在时的连接次数:', beforeRecovery);
    c.check('接收端不存在时真实浏览器中的重试受限', beforeRecovery >= 1 && beforeRecovery <= 3, beforeRecovery);
    await noReceiverWorker.eval(`
        chrome.runtime.onConnect.addListener((port) => {
            if (port.name !== 'HeartBeat') { return; }
            port.onMessage.addListener((message) => {
                if (message === 'HeartBeat') { globalThis.testHeartbeatMessages++; }
            });
            port.postMessage('HeartBeat');
        });
    `);
    const received = await until(() => noReceiverWorker.eval('testHeartbeatMessages > 0'), 7000);
    c.check('接收端重新出现后收到心跳', !!received);
    const afterRecovery = await attemptsInPage();
    await sleep(1400);
    c.check('接收端恢复后连接保持稳定', await attemptsInPage() === afterRecovery);
});
