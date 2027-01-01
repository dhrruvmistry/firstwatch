// The status word at the top. It is drawn only with horizontal lines. While requests are
// failing the lines shake and turn red; when the shop is well they are still and straight.

const STEP = 4;
const calm = matchMedia("(prefers-reduced-motion: reduce)");
const ease = (t) => 1 - (1 - t) ** 3;

export class Signal {
  constructor(canvas) {
    this.c = canvas;
    this.g = canvas.getContext("2d");
    this.text = null; this.mask = null; this.prev = null;
    this.level = 0; this.hot = false; this.born = 0; this.raf = 0; this.visible = true;
    this.ro = new ResizeObserver(() => this.resize());
    this.ro.observe(canvas);
    this.io = new IntersectionObserver(([e]) => { this.visible = e.isIntersecting; if (this.visible) this.kick(); });
    this.io.observe(canvas);
  }

  // level: 0 calm to 1 shaking hard
  async set(text, level = 0) {
    this.level = level;
    this.hot = level > 0;
    if (text !== this.text) {
      this.text = text;
      await document.fonts.load("900 100px Archivo", text).catch(() => {});
      this.prev = this.mask;
      this.resize(true);
      this.born = performance.now();
    }
    this.kick();
  }

  resize(keepPrev = false) {
    const { clientWidth: w, clientHeight: h } = this.c;
    if (!w || !h) return;
    const d = Math.min(2, devicePixelRatio || 1);
    if (!keepPrev || this.w !== w || this.h !== h) this.prev = null;
    this.w = w; this.h = h;
    this.gap = h < 150 ? 5 : 7;
    this.c.width = w * d; this.c.height = h * d;
    this.g.setTransform(d, 0, 0, d, 0, 0);
    if (this.text != null) this.mask = this.raster(this.text);
    this.kick();
  }

  // how much of the glyph covers each sample point, softened sideways so strokes swell and taper
  raster(text) {
    const { w, h, gap: GAP } = this, o = new OffscreenCanvas(w, h), g = o.getContext("2d", { willReadFrequently: true });
    const font = (s) => { g.font = `900 ${s}px Archivo, sans-serif`; if ("fontStretch" in g) g.fontStretch = "expanded"; };
    font(100);
    const m = g.measureText(text), tall = m.actualBoundingBoxAscent + m.actualBoundingBoxDescent;
    const size = 100 * Math.min((h * 0.86) / tall, (w * 0.94) / m.width);
    font(size);
    const f = g.measureText(text);
    g.fillText(text, w * 0.03 + f.actualBoundingBoxLeft, h / 2 + (f.actualBoundingBoxAscent - f.actualBoundingBoxDescent) / 2);
    const px = g.getImageData(0, 0, w, h).data;
    const cols = Math.ceil(w / STEP) + 1, rows = Math.floor(h / GAP);
    const out = new Float32Array(cols * rows);
    for (let r = 0; r < rows; r++) {
      const y = Math.min(h - 1, Math.round((r + 0.5) * GAP));
      for (let c = 0; c < cols; c++) {
        let s = 0;
        for (let k = -2; k <= 2; k++) s += px[(y * w + Math.min(w - 1, Math.max(0, c * STEP + k * 2))) * 4 + 3];
        out[r * cols + c] = s / 1275;
      }
    }
    return { out, cols, rows };
  }

  kick() { if (!this.raf) this.raf = requestAnimationFrame((t) => this.draw(t)); }

  draw(now) {
    this.raf = 0;
    if (!this.c.isConnected) { this.ro.disconnect(); this.io.disconnect(); return; }
    if (!this.mask || !this.w) return;
    const { g, w, h, gap: GAP, mask: { out, cols, rows }, prev } = this;
    const css = getComputedStyle(this.c), ink = css.getPropertyValue(this.hot ? "--fault" : "--ink");
    const still = calm.matches;
    const age = still ? 1 : Math.min(1, (now - this.born) / 1500), front = ease(age) * 1.25;
    const t = still ? 1.3 : now / 1000;
    const top = (h - rows * GAP) / 2 + GAP / 2;
    const old = prev && prev.out.length === out.length ? prev.out : null;

    g.clearRect(0, 0, w, h);
    const all = new Path2D();
    for (let r = 0; r < rows; r++) {
      const under = [];
      const y0 = top + r * GAP;
      for (let c = 0; c < cols; c++) {
        const u = c / (cols - 1);
        const shown = Math.min(1, Math.max(0, (front - u) / 0.25));
        const i = r * cols + c;
        const m = out[i] * shown + (old ? old[i] * (1 - shown) : 0);
        const amp = this.level * GAP * 0.55 * shown;
        const y = y0 + (amp ? amp * (Math.sin(c * 0.21 + t * 2.6 + r * 0.7) * 0.6 + Math.sin(c * 0.53 - t * 4.1 + r * 1.3) * 0.4) : 0);
        const half = 0.45 + m * GAP * 0.39;
        if (c) all.lineTo(c * STEP, y - half); else all.moveTo(0, y - half);
        under.push(y + half);
      }
      for (let c = cols - 1; c >= 0; c--) all.lineTo(c * STEP, under[c]);
      all.closePath();
    }
    g.fillStyle = ink;
    g.fill(all);
    if (this.visible && !document.hidden && !still && (age < 1 || this.level > 0)) this.kick();
  }
}
document.addEventListener("visibilitychange", () => { if (!document.hidden) document.querySelectorAll("canvas").forEach((c) => c.signal?.kick()); });
