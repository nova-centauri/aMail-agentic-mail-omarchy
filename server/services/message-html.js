import sanitizeHtml from 'sanitize-html';
import { parseFragment, serialize } from 'parse5';

const ALLOWED_DATA_IMAGE = /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/=\s]+$/i;
const MAX_EMBEDDED_IMAGE_LENGTH = 1_500_000;

const sanitizerOptions = {
  allowedTags: [
    'a', 'abbr', 'b', 'blockquote', 'br', 'caption', 'code', 'del', 'details', 'div', 'em', 'figcaption',
    'figure', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'i', 'img', 'li', 'ol', 'p', 'pre', 's', 'small',
    'span', 'strong', 'sub', 'summary', 'sup', 'table', 'tbody', 'td', 'th', 'thead', 'tr', 'u', 'ul',
  ],
  allowedAttributes: {
    a: ['href', 'title', 'name'],
    img: ['src', 'alt', 'title', 'width', 'height'],
    '*': ['align', 'colspan', 'rowspan'],
  },
  allowedSchemes: ['http', 'https', 'mailto'],
  allowedSchemesByTag: { img: ['http', 'https', 'data', 'cid'] },
  // Deliberately no style attributes: even CSS can retrieve external resources
  // through url(), disguise click targets, or create a hostile mail layout.
  allowProtocolRelative: false,
  disallowedTagsMode: 'discard',
};

function isHttpUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

function isLikelyTracker(url, width, height) {
  const dimensionsAreTiny = Number(width) <= 1 && Number(height) <= 1;
  return dimensionsAreTiny || /(?:pixel|track|beacon|open(?:ed)?|spacer|analytics)/i.test(url);
}

export function toSafeHtmlFromText(text) {
  return String(text || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/\r?\n/g, '<br>');
}

export function textSnippet(value, maxLength = 220) {
  const plain = String(value || '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return plain.length > maxLength ? `${plain.slice(0, maxLength - 1).trimEnd()}…` : plain;
}

// Use the HTML parser's native attribute lists. Visiting in document order keeps
// token issuance stable, including for images inside nested layout tables.
function rewriteMailAttributes(markup, { link, image }) {
  const fragment = parseFragment(String(markup || ''));
  const nodes = fragment.childNodes.slice().reverse();
  while (nodes.length) {
    const node = nodes.pop();
    const children = node.childNodes;
    if (children) {
      for (let i = children.length - 1; i >= 0; i--) nodes.push(children[i]);
    }
    const edit = node.tagName === 'a' ? link : node.tagName === 'img' ? image : null;
    if (!edit) continue;
    const attrs = Object.fromEntries(node.attrs.map(({ name, value }) => [name, value]));
    edit(attrs);
    node.attrs = Object.entries(attrs).map(([name, value]) => ({ name, value }));
  }
  return serialize(fragment);
}

/**
 * Sanitizes a mail body without loading a single remote byte. External images
 * are retained as inert placeholders; they receive a signed proxied URL only
 * when a message is read back through the API.
 */
export function sanitizeEmailHtml(value) {
  const cleaned = sanitizeHtml(String(value || ''), sanitizerOptions);
  let remoteImageCount = 0;
  let trackerCount = 0;
  const html = rewriteMailAttributes(cleaned, {
    link(attrs) {
      if (isHttpUrl(attrs.href)) {
        attrs.target = '_blank';
        attrs.rel = 'noopener noreferrer';
      }
    },
    image(attrs) {
      const source = attrs.src || '';
      // Every image starts inert. Only a bounded embedded bitmap keeps its src.
      delete attrs.src;
      if (isHttpUrl(source)) {
        const tracker = isLikelyTracker(source, attrs.width, attrs.height);
        remoteImageCount += 1;
        if (tracker) trackerCount += 1;
        attrs['data-remote-url'] = source;
        attrs['data-remote-blocked'] = tracker ? 'tracker' : 'image';
        attrs.loading = 'lazy';
        attrs.referrerpolicy = 'no-referrer';
        attrs.alt ||= tracker ? 'Tracking image blocked' : 'Remote image blocked';
      } else if (/^cid:/i.test(source)) {
        attrs['data-cid'] = source.slice(4).replace(/^<|>$/g, '');
        attrs.alt ||= 'Inline image';
      } else if (source.startsWith('data:')) {
        if (source.length <= MAX_EMBEDDED_IMAGE_LENGTH && ALLOWED_DATA_IMAGE.test(source)) {
          attrs.src = source;
        } else {
          attrs.alt = 'Unsafe embedded image removed';
        }
      } else {
        attrs.alt ||= 'Inline image unavailable';
      }
    },
  });
  return { html, remoteImageCount, trackerCount };
}

export function hydrateRemoteContent(html, { issueToken }) {
  let remoteImageCount = 0;
  const hydrated = rewriteMailAttributes(html, {
    image(attrs) {
      // Never issue a relay URL for a tracking pixel, even on an explicit load.
      if (attrs['data-remote-blocked'] === 'tracker') return;
      const url = attrs['data-remote-url'];
      if (url === undefined) return;
      if (!isHttpUrl(url)) {
        delete attrs['data-remote-url'];
        return;
      }
      attrs['data-remote-content'] = `/api/content/remote?token=${encodeURIComponent(issueToken(url))}`;
      remoteImageCount += 1;
    },
  });
  return { html: hydrated, remoteImageCount };
}

function normalizeCid(value) {
  return String(value || '').replace(/^<|>$/g, '').toLowerCase();
}

/**
 * Point cid: images at same-origin attachment URLs. These are IMAP parts, not
 * remote fetches, so they can render as soon as a message is opened.
 */
export function hydrateCidImages(html, attachments = []) {
  const byCid = new Map();
  for (const attachment of attachments) {
    const cid = normalizeCid(attachment?.contentId);
    if (cid && attachment.url) byCid.set(cid, attachment);
  }
  const hydrated = rewriteMailAttributes(html, {
    image(attrs) {
      const attachment = byCid.get(normalizeCid(attrs['data-cid']));
      if (!attachment) return;
      attrs.src = attachment.url;
      attrs.referrerpolicy = 'no-referrer';
    },
  });
  return { html: hydrated };
}
