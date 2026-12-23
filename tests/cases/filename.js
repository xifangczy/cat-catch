// 地址没有后缀、类型是通用类型时 只有附件名能识别出视频
'use strict';
const { launch, serve, send, html, fixture, test, until } = require('../lib/harness.js');

test('文件名里的百分号', async (c) => {
    const files = {
        '/literal': ['100% ready.mp4', '100% ready.mp4'],
        '/escaped': ['50%25%20off.mp4', '50% off.mp4'],
        '/utf8': ['%E7%8C%AB%20clip.mp4', '猫 clip.mp4'],
        '/path%.mp4': [null, 'path%.mp4']
    };
    const site = await serve((req, res, url) => {
        if (url.pathname == '/page.html') { return html(res, ''); }
        if (!files[url.pathname]) { return; }
        const [name] = files[url.pathname];
        const headers = name ? { 'Content-Disposition': `attachment; filename="${name}"` } : {};
        send(req, res, fixture('video.mp4'), 'application/octet-stream', headers);
        return true;
    });
    c.defer(site.close);
    const browser = await launch();
    c.defer(browser.close);
    const page = await browser.open(site.origin + '/page.html');
    const tabId = await browser.tabId('/page.html');
    for (const path of Object.keys(files)) {
        await page.eval(`fetch('${path}').then(res => res.arrayBuffer()).then(() => true)`);
    }
    const list = () => browser.sw.eval(`(cacheData[${tabId}] || []).map(item => [new URL(item.url).pathname, item.name, item.ext])`);
    await until(async () => (await list()).length >= Object.keys(files).length);
    const items = await list();
    for (const [path, [, expected]] of Object.entries(files)) {
        c.check(path + ' 识别为 ' + expected, items.some(([url, name, ext]) => url == path && name == expected && ext == 'mp4'), items);
    }
});
