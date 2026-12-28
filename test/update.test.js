// @ts-check
// Which release counts as a new version of Dispatch.
'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { newer, isNewer } = require('../src/update');

const url = 'https://github.com/kirloi/Dispatch/releases/download/v0.10.0/dispatch-0.10.0.vsix';
const release = (tag, address = url) => ({ tag_name: tag, assets: [{ name: 'dispatch-0.10.0.vsix', browser_download_url: address, size: 7 }] });

test('versions are compared by number', () => {
    assert.equal(isNewer('0.10.0', '0.9.2'), true);
    assert.equal(isNewer('0.7.0', '0.7.0'), false);
    assert.equal(isNewer('0.6.9', '0.7.0'), false);
    assert.equal(isNewer('1.0.0', '0.9.9'), true);
    assert.equal(isNewer('next', '0.7.0'), false);
});

test('only a newer .vsix of its own releases is taken', () => {
    assert.deepEqual(newer(release('v0.10.0'), '0.7.0'), { version: '0.10.0', name: 'dispatch-0.10.0.vsix', url, size: 7 });
    assert.equal(newer(release('v0.10.0'), '0.10.0'), null);
    assert.equal(newer(release('v0.10.0', 'https://example.com/dispatch-0.10.0.vsix'), '0.7.0'), null);
    assert.equal(newer(release('v0.11.0'), '0.7.0'), null);
    assert.equal(newer({ message: 'rate limit' }, '0.7.0'), null);
    assert.equal(newer(null, '0.7.0'), null);
});
