'use strict';
const { launch, test } = require('../lib/harness.js');

test('在线 FFmpeg 返回实际投递状态', async (c) => {
    const browser = await launch();
    c.defer(browser.close);
    const page = await browser.open(browser.url('json.html'));
    const send = () => page.eval(`chrome.runtime.sendMessage({
        Message: 'catCatchFFmpeg', action: 'openFFmpeg', tabId: 1
    })`);

    // A matching, loaded page without the extension's message receiver.
    await browser.sw.eval(`
        chrome.tabs.query = (_, done) => done([{ id: 2147483647, status: 'complete' }]);
        true;
    `);
    c.check('投递失败时返回 error', await send() === 'error');

    // Simulate a failed tab creation with a real browser lastError.
    await browser.sw.eval(`
        chrome.tabs.query = (_, done) => done([]);
        chrome.tabs.create = (_, done) => {
            chrome.tabs.get(2147483647, () => done());
        };
        true;
    `);
    c.check('创建标签失败时返回 error', await send() === 'error');

    await browser.sw.eval(`
        chrome.tabs.query = (_, done) => done([{ id: 1, status: 'loading' }]);
        true;
    `);
    c.check('标签仍在加载时保留排队确认', await send() === 'ok');

    await browser.sw.eval(`
        chrome.tabs.query = (_, done) => done([{ id: 1, status: 'complete' }]);
        chrome.tabs.sendMessage = (_, data, done) => done();
        true;
    `);
    c.check('投递成功时返回 ok', await send() === 'ok');
});
