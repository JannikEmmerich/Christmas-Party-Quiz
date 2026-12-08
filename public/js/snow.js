// Subtle falling snow on a full-screen <canvas> (cheap: ~80 dots per frame).

export function startSnow(canvas, { density = 1 } = {}) {
  const ctx = canvas.getContext('2d');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  let width = 0;
  let height = 0;
  let flakes = [];

  const makeFlake = (anywhere) => ({
    x: Math.random() * width,
    y: anywhere ? Math.random() * height : -8,
    r: 1 + Math.random() * 2.6,
    speed: 0.35 + Math.random() * 0.9,
    phase: Math.random() * Math.PI * 2,
    alpha: 0.25 + Math.random() * 0.5,
  });

  function resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    width = window.innerWidth;
    height = window.innerHeight;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const count = Math.round(((width * height) / 24000) * density * (reduced ? 0.3 : 1));
    while (flakes.length < count) flakes.push(makeFlake(true));
    flakes.length = count;
  }

  let last = performance.now();
  function frame(now) {
    const dt = Math.min(50, now - last) / 16.7;
    last = now;
    ctx.clearRect(0, 0, width, height);
    ctx.fillStyle = '#ffffff';
    for (const f of flakes) {
      f.y += f.speed * dt * (reduced ? 0.3 : 1);
      f.phase += 0.012 * dt;
      f.x += Math.sin(f.phase) * 0.35 * dt;
      if (f.y > height + 8) Object.assign(f, makeFlake(false));
      if (f.x > width + 8) f.x = -8;
      else if (f.x < -8) f.x = width + 8;
      ctx.globalAlpha = f.alpha;
      ctx.beginPath();
      ctx.arc(f.x, f.y, f.r, 0, Math.PI * 2);
      ctx.fill();
    }
    requestAnimationFrame(frame);
  }

  window.addEventListener('resize', resize);
  resize();
  requestAnimationFrame(frame);
}
