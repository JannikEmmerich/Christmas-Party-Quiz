// QR codes as SVG, rendered on the server (no CDN, no client library).

import qrcode from 'qrcode-generator';

/** Returns an SVG document encoding `text` (ASCII, e.g. a URL). */
export function qrSvg(text, { margin = 2 } = {}) {
  const qr = qrcode(0, 'M'); // type 0 = smallest version that fits, error correction level M
  qr.addData(text);
  qr.make();
  const count = qr.getModuleCount();
  const size = count + margin * 2;
  let path = '';
  // One path segment per horizontal run of dark modules keeps the SVG small.
  for (let row = 0; row < count; row++) {
    for (let col = 0; col < count; ) {
      if (!qr.isDark(row, col)) {
        col++;
        continue;
      }
      let run = 1;
      while (col + run < count && qr.isDark(row, col + run)) run++;
      path += `M${col + margin} ${row + margin}h${run}v1h-${run}z`;
      col += run;
    }
  }
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges">` +
    `<rect width="${size}" height="${size}" fill="#fff"/><path fill="#000" d="${path}"/></svg>`
  );
}
