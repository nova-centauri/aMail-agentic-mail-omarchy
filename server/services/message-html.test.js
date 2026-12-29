import assert from 'node:assert/strict';
import test from 'node:test';
import { hydrateCidImages, hydrateRemoteContent, sanitizeEmailHtml, toSafeHtmlFromText } from './message-html.js';

test('external mail content is inert by default and known trackers never get a relay URL', () => {
  const source = [
    '<script>window.pwned = true</script>',
    '<img src="https://pixels.example/open" width="1" height="1">',
    '<img src="https://cdn.example/logo.png" alt="Logo">',
    '<a href="https://example.test/path" onclick="alert(1)">Open</a>',
  ].join('');

  const sanitized = sanitizeEmailHtml(source);
  assert.equal(sanitized.remoteImageCount, 2);
  assert.equal(sanitized.trackerCount, 1);
  assert.doesNotMatch(sanitized.html, /<script/i);
  assert.doesNotMatch(sanitized.html, /onclick=/i);
  assert.match(sanitized.html, /data-remote-blocked="tracker"/);
  assert.match(sanitized.html, /data-remote-blocked="image"/);

  const issuedFor = [];
  const hydrated = hydrateRemoteContent(sanitized.html, {
    issueToken: (url) => {
      issuedFor.push(url);
      return `signed:${issuedFor.length}`;
    },
  });
  assert.deepEqual(issuedFor, ['https://cdn.example/logo.png']);
  assert.equal(hydrated.remoteImageCount, 1);
  assert.match(hydrated.html, /data-remote-content="\/api\/content\/remote\?token=signed%3A1"/);
  assert.doesNotMatch(hydrated.html, /token=.*pixels/i);
});

test('cid images stay inert until mapped to a same-origin attachment URL', () => {
  const sanitized = sanitizeEmailHtml('<img src="cid:logo@example" alt="Logo">');
  assert.doesNotMatch(sanitized.html, /src="cid:/i);
  assert.match(sanitized.html, /data-cid="logo@example"/);

  const hydrated = hydrateCidImages(sanitized.html, [{
    contentId: 'logo@example',
    url: '/api/content/attachment?token=signed',
  }]);
  assert.match(hydrated.html, /src="\/api\/content\/attachment\?token=signed"/);
});

test('plain-text mail is safely escaped before it reaches an HTML reader', () => {
  const html = toSafeHtmlFromText('<img src=x onerror=alert(1)>\nHello & goodbye');
  assert.match(html, /&lt;img/);
  assert.match(html, /Hello &amp; goodbye/);
  assert.match(html, /<br>/);
});

test('nested links and images preserve encoded text and issue tokens in document order', () => {
  const { html } = sanitizeEmailHtml([
    '<table><tr><td><a href="https://shop.example/?a=1&amp;b=2">',
    '<img src="https://shop.example/first?a=1&amp;b=2" alt="Parts &amp; tools">',
    '</a></td></tr></table>',
    '<img src="https://shop.example/second">',
    '<a href="mailto:parts@example.test">Email</a>',
  ].join(''));
  assert.match(html, /target="_blank" rel="noopener noreferrer"/);
  assert.match(html, /<a href="mailto:parts@example.test">Email<\/a>/);
  assert.match(html, /alt="Parts &amp; tools"/);
  assert.doesNotMatch(html, /\ssrc=/);
  const requests = [];
  const hydrated = hydrateRemoteContent(html, { issueToken: (url) => String(requests.push(url)) });
  assert.deepEqual(requests, ['https://shop.example/first?a=1&b=2', 'https://shop.example/second']);
  assert.equal(hydrated.remoteImageCount, 2);
  assert.doesNotMatch(hydrated.html, /&amp;amp;|\ssrc=/);
});

test('only matching inline attachments and safe embedded bitmaps acquire an image source', () => {
  const { html } = sanitizeEmailHtml([
    '<img src="CID:Photo@Example.test"><img src="cid:missing@example.test">',
    '<img src="data:image/png;base64,b2s="><img src="data:text/plain;base64,b2s=">',
  ].join(''));
  const result = hydrateCidImages(html, [{
    contentId: '<photo@example.test>',
    url: '/api/content/attachment?token=test',
  }]);
  assert.equal(result.html.match(/\ssrc=/g)?.length, 2);
  assert.match(result.html, /src="\/api\/content\/attachment\?token=test"/);
  assert.match(result.html, /src="data:image\/png;base64,b2s="/);
  assert.doesNotMatch(result.html, /data:text|src="cid:/i);
});
