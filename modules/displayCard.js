/**
 * OmniBots - Universal Display Card Renderer (@napi-rs/canvas with safe pure-JS SVG fallback)
 * Renders sleek 900x360 cards for Welcome/Farewell, Custom Forms, Staff & Custom Applications.
 * Zero crash risk on hosts where optional @napi-rs/canvas binary is unavailable.
 */

let canvasLib = null;
try {
  canvasLib = require('@napi-rs/canvas');
} catch {
  canvasLib = null;
}

function escapeXml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizeHex(input, fallback = '#6366F1') {
  return /^#[0-9A-Fa-f]{6}$/.test(String(input || '').trim()) ? String(input).trim() : fallback;
}

async function fetchImageBuffer(url) {
  if (!url || !/^https?:\/\//i.test(url)) return null;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) return null;
    const arr = await res.arrayBuffer();
    return Buffer.from(arr);
  } catch {
    return null;
  }
}

function wrapTextLines(text, maxChars = 54, maxLines = 3) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  const words = clean.split(' ');
  const lines = [];
  let current = '';

  for (const w of words) {
    const candidate = current ? `${current} ${w}` : w;
    if (candidate.length <= maxChars) {
      current = candidate;
    } else {
      if (current) lines.push(current);
      current = w.slice(0, maxChars);
      if (lines.length >= maxLines) break;
    }
  }
  if (current && lines.length < maxLines) lines.push(current);
  if (lines.length === maxLines && words.join(' ').length > lines.join(' ').length) {
    lines[maxLines - 1] = lines[maxLines - 1].replace(/.{0,3}$/, '...');
  }
  return lines;
}

/**
 * Render Display Card returning { buffer, filename, mimeType, renderer }
 */
async function generateDisplayCard({
  title = 'OmniBots Card',
  description = '',
  serverName = 'Discord Server',
  serverIconUrl = '',
  avatarUrl = '',
  statusLabel = 'OPEN',
  footerText = '',
  accentColor = '#6366F1'
} = {}) {
  const width = 900;
  const height = 360;
  const accent = sanitizeHex(accentColor, '#6366F1');
  const badgeText = String(statusLabel || 'OPEN').toUpperCase().slice(0, 18);
  const titleText = String(title || serverName).slice(0, 56);
  const descLines = wrapTextLines(description, 56, 3);
  const iconToLoad = avatarUrl || serverIconUrl;
  const iconBuf = await fetchImageBuffer(iconToLoad);
  const initials = String(serverName || title || 'OB')
    .split(/\s+/)
    .map(w => w[0])
    .join('')
    .slice(0, 2)
    .toUpperCase();

  // Primary: Native @napi-rs/canvas PNG rendering
  if (canvasLib && typeof canvasLib.createCanvas === 'function') {
    try {
      const canvas = canvasLib.createCanvas(width, height);
      const ctx = canvas.getContext('2d');

      // Base obsidian surface
      ctx.fillStyle = '#090A0F';
      ctx.fillRect(0, 0, width, height);

      // Subtle architectural inner card
      const pad = 22;
      const cw = width - pad * 2;
      const ch = height - pad * 2;
      ctx.fillStyle = '#11131A';
      ctx.beginPath();
      ctx.roundRect(pad, pad, cw, ch, 16);
      ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,0.09)';
      ctx.lineWidth = 1.5;
      ctx.stroke();

      // Subtle top-right radial accent tint
      const grad = ctx.createRadialGradient(width - 90, 60, 10, width - 90, 60, 320);
      grad.addColorStop(0, `${accent}2E`);
      grad.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.roundRect(pad, pad, cw, ch, 16);
      ctx.fill();

      // Server Icon / Avatar circle
      const cx = 104;
      const cy = 128;
      const r = 46;
      ctx.save();
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.closePath();
      ctx.fillStyle = '#1A1D26';
      ctx.fill();
      ctx.lineWidth = 2.5;
      ctx.strokeStyle = accent;
      ctx.stroke();
      ctx.clip();

      let drewIcon = false;
      if (iconBuf && typeof canvasLib.loadImage === 'function') {
        try {
          const img = await canvasLib.loadImage(iconBuf);
          ctx.drawImage(img, cx - r, cy - r, r * 2, r * 2);
          drewIcon = true;
        } catch {}
      }
      ctx.restore();

      if (!drewIcon) {
        ctx.fillStyle = '#FAFAFA';
        ctx.font = 'bold 28px Inter, Arial, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(initials, cx, cy);
        ctx.textAlign = 'left';
        ctx.textBaseline = 'alphabetic';
      }

      // Status Pill (top right)
      ctx.font = 'bold 13px "JetBrains Mono", Menlo, monospace';
      const pillW = Math.max(88, ctx.measureText(badgeText).width + 34);
      const pillX = width - pad - 28 - pillW;
      const pillY = 48;
      ctx.fillStyle = `${accent}24`;
      ctx.strokeStyle = accent;
      ctx.lineWidth = 1.25;
      ctx.beginPath();
      ctx.roundRect(pillX, pillY, pillW, 30, 15);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#FAFAFA';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(badgeText, pillX + pillW / 2, pillY + 15);
      ctx.textAlign = 'left';
      ctx.textBaseline = 'alphabetic';

      // Server label
      ctx.fillStyle = '#A1A1AA';
      ctx.font = '600 15px Inter, Arial, sans-serif';
      ctx.fillText(String(serverName || 'Discord Server').slice(0, 44).toUpperCase(), 178, 92);

      // Headline Title
      ctx.fillStyle = '#FAFAFA';
      ctx.font = 'bold 34px Inter, Arial, sans-serif';
      ctx.fillText(titleText, 178, 138);

      // Description Lines
      ctx.fillStyle = '#D4D4D8';
      ctx.font = '400 20px Inter, Arial, sans-serif';
      descLines.forEach((line, idx) => {
        ctx.fillText(line, 178, 184 + idx * 30);
      });

      // Footer text
      if (footerText) {
        ctx.fillStyle = '#71717A';
        ctx.font = '500 14px "JetBrains Mono", Menlo, monospace';
        ctx.fillText(String(footerText).slice(0, 72), 56, height - 54);
      }

      // Bottom Accent Bar
      ctx.fillStyle = accent;
      ctx.beginPath();
      ctx.roundRect(pad, height - pad - 8, cw, 8, [0, 0, 16, 16]);
      ctx.fill();

      return {
        buffer: canvas.toBuffer('image/png'),
        filename: 'display-card.png',
        mimeType: 'image/png',
        renderer: 'canvas'
      };
    } catch {}
  }

  // Fallback: Pure-JS crisp SVG (zero native build dependency)
  const avatarDataUri = iconBuf ? `data:image/png;base64,${iconBuf.toString('base64')}` : '';
  const svgLines = descLines
    .map((line, i) => `<text x="178" y="${184 + i * 30}" fill="#D4D4D8" font-family="Inter, Arial, sans-serif" font-size="20">${escapeXml(line)}</text>`)
    .join('\n');

  const svg = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
  <defs>
    <clipPath id="dcAvatarClip"><circle cx="104" cy="128" r="46"/></clipPath>
    <radialGradient id="dcGlow" cx="90%" cy="15%" r="55%">
      <stop offset="0%" stop-color="${accent}" stop-opacity="0.20"/>
      <stop offset="100%" stop-color="${accent}" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="${width}" height="${height}" fill="#090A0F"/>
  <rect x="22" y="22" width="856" height="316" rx="16" fill="#11131A" stroke="rgba(255,255,255,0.09)" stroke-width="1.5"/>
  <rect x="22" y="22" width="856" height="316" rx="16" fill="url(#dcGlow)"/>
  <circle cx="104" cy="128" r="46" fill="#1A1D26" stroke="${accent}" stroke-width="2.5"/>
  ${avatarDataUri
    ? `<image href="${avatarDataUri}" x="58" y="82" width="92" height="92" clip-path="url(#dcAvatarClip)" preserveAspectRatio="xMidYMid slice"/>`
    : `<text x="104" y="137" text-anchor="middle" fill="#FAFAFA" font-family="Inter, Arial, sans-serif" font-size="28" font-weight="700">${escapeXml(initials)}</text>`}
  <rect x="${width - 170}" y="48" width="120" height="30" rx="15" fill="${accent}" fill-opacity="0.16" stroke="${accent}" stroke-width="1.2"/>
  <text x="${width - 110}" y="68" text-anchor="middle" fill="#FAFAFA" font-family="Menlo, monospace" font-size="12" font-weight="700">${escapeXml(badgeText)}</text>
  <text x="178" y="92" fill="#A1A1AA" font-family="Inter, Arial, sans-serif" font-size="14" font-weight="600">${escapeXml(String(serverName || 'Discord Server').slice(0, 44).toUpperCase())}</text>
  <text x="178" y="138" fill="#FAFAFA" font-family="Inter, Arial, sans-serif" font-size="32" font-weight="700">${escapeXml(titleText)}</text>
  ${svgLines}
  ${footerText ? `<text x="56" y="306" fill="#71717A" font-family="Menlo, monospace" font-size="14">${escapeXml(String(footerText).slice(0, 72))}</text>` : ''}
  <rect x="22" y="330" width="856" height="8" rx="4" fill="${accent}"/>
</svg>`;

  return {
    buffer: Buffer.from(svg, 'utf8'),
    filename: 'display-card.svg',
    mimeType: 'image/svg+xml',
    renderer: 'svg-fallback'
  };
}

module.exports = {
  generateDisplayCard,
  hasCanvasSupport: () => Boolean(canvasLib)
};
